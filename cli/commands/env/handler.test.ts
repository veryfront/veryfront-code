import "#veryfront/schemas/_test-setup.ts";

import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit } from "#veryfront/testing/mock-fetch.ts";
import { parseCliArgs } from "#cli/shared/args";
import type { ResolvedConfig } from "#cli/shared/config";
import type { ParsedArgs } from "#cli/shared/types";
import { VeryfrontError } from "veryfront/errors";
import type { WireEnvironment } from "../../shared/deployment/control-plane.ts";
import { setJsonMode } from "../../shared/json-output.ts";
import type { EnvironmentTokenDependencies } from "./command.ts";
import { handleEnvCommand } from "./handler.ts";
import { envHelp } from "./command-help.ts";

const dependencies: EnvironmentTokenDependencies = {
  resolveConfig: () =>
    Promise.resolve({
      apiUrl: "https://control.example.test/api",
      apiToken: "test-api-key",
      projectSlug: "my-project",
    }),
  createControlPlane: () => ({
    getProject: () => Promise.resolve({ id: "project-id", slug: "my-project" }),
    createEnvironmentAccessToken: () =>
      Promise.resolve({ accessToken: "bound-token", expiresIn: 300 }),
  }),
};

async function captureConsole(fn: () => Promise<void>): Promise<{
  stdout: string[];
  stderr: string[];
}> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.log = (...args: unknown[]) => stdout.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => stderr.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => stderr.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
  }
  return { stdout, stderr };
}

describe("handleEnvCommand", () => {
  it("prints only the token in human mode, including with --verbose", async () => {
    setJsonMode(false);

    const output = await captureConsole(() =>
      handleEnvCommand(
        { _: ["env", "token"], env: "production", verbose: true } as ParsedArgs,
        dependencies,
      )
    );

    assertEquals(output, { stdout: ["bound-token"], stderr: [] });
  });

  it("prints the standard JSON envelope with the API expiry", async () => {
    setJsonMode(true);
    try {
      const output = await captureConsole(() =>
        handleEnvCommand(
          { _: ["env", "token"], env: "production", json: true } as ParsedArgs,
          dependencies,
        )
      );

      assertEquals(output.stderr, []);
      assertEquals(output.stdout.length, 1);
      const [jsonOutput] = output.stdout;
      assertExists(jsonOutput);
      assertEquals(JSON.parse(jsonOutput), {
        success: true,
        command: "env",
        data: {
          access_token: "bound-token",
          expires_in: 300,
        },
      });
    } finally {
      setJsonMode(false);
    }
  });

  for (
    const [subcommand, suggestion] of [
      ["var", "Did you mean vars? "],
      ["tokens", "Did you mean token? "],
      ["unrelated", ""],
    ] as const
  ) {
    it(`rejects ${subcommand} with the appropriate usage error`, async () => {
      const error = await assertRejects(
        () => handleEnvCommand({ _: ["env", subcommand] } as ParsedArgs, dependencies),
        VeryfrontError,
      );

      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
      assertEquals(error.exitCode, 2);
      assertEquals(
        error.detail,
        `Unknown env subcommand: ${subcommand}. ${suggestion}Usage: veryfront env create <name> | veryfront env list | veryfront env token --env <name> | veryfront env vars --env <name> | veryfront env vars get|set|rename|delete ... | veryfront env delete <name> | veryfront env rename <name> <new-name>`,
      );
    });
  }

  it("requires a subcommand", async () => {
    const error = await assertRejects(() =>
      handleEnvCommand({ _: ["env"] } as ParsedArgs, dependencies)
    );

    assertStringIncludes(String(error), "Environment subcommand is required");
    assertStringIncludes(
      String(error),
      "Usage: veryfront env create <name> | veryfront env list | veryfront env token --env <name> | veryfront env vars --env <name> | veryfront env vars get|set|rename|delete ... | veryfront env delete <name> | veryfront env rename <name> <new-name>",
    );
    assertEquals((error as { exitCode?: number }).exitCode, 2);
  });
});

describe("veryfront env list", () => {
  const environments: WireEnvironment[] = [
    {
      id: "env-1",
      name: "production",
      protected: false,
      hostname: "app.example.test",
      active_deployment: { id: "deployment-1", release_id: "release-1", status: "deployed" },
      deployment: { id: "deployment-2", release: { id: "release-2", name: "pending" } },
      domains: ["shop.example.test", "custom.example.test"],
    },
    { id: "env-2", name: "staging", protected: true, hostname: null, active_deployment: null },
  ];

  function mockList(records: typeof environments) {
    const calls: unknown[] = [];
    const listDependencies = {
      resolveConfig: (dir?: string) => {
        calls.push({ dir });
        return Promise.resolve({
          apiUrl: "https://control.example.test/api",
          apiToken: "test-api-key",
          projectSlug: "linked-project",
          projectId: "linked-id",
        });
      },
      createListClient: (config: ResolvedConfig) => {
        calls.push({ projectSlug: config.projectSlug, projectId: config.projectId });
        return {
          get<T>(path: string, params?: Record<string, string>): Promise<T> {
            calls.push({ path, params });
            const page = params?.cursor ? { data: records.slice(1), page_info: { next: null } } : {
              data: records.slice(0, 1),
              page_info: { next: records.length > 1 ? "env-1" : null },
            };
            return Promise.resolve(page as T);
          },
        };
      },
    };
    return { calls, listDependencies };
  }

  for (const sort of ["name", "updated"]) {
    for (const json of [false, true]) {
      it(`forwards ${sort} sort on every page and preserves served order (json=${json})`, async () => {
        const records = [...environments].reverse();
        const { calls, listDependencies } = mockList(records);
        setJsonMode(json);
        try {
          const output = await captureConsole(() =>
            handleEnvCommand(
              parseCliArgs(["env", "list", "--sort", sort, "--search", "test"]),
              listDependencies,
            )
          );
          const params = {
            limit: "100",
            search: "test",
            sort_by: sort === "updated" ? "updated_at" : "name",
            sort_order: sort === "updated" ? "desc" : "asc",
          };
          assertEquals(calls.slice(2), [
            { path: "/projects/linked-id/environments", params },
            { path: "/projects/linked-id/environments", params: { ...params, cursor: "env-1" } },
          ]);
          assertEquals(output.stderr, []);
          if (json) {
            assertEquals(JSON.parse(output.stdout.join("\n")).data.environments, records);
          } else {
            assertEquals(output.stdout, [
              "staging  env-2  no active deployment  private",
              "production  env-1  app.example.test  release release-1  shop.example.test, custom.example.test",
            ]);
          }
        } finally {
          setJsonMode(false);
        }
      });
    }
  }

  for (const flags of [[], ["--sort", "updated"]]) {
    it(`shows UTC update times when available (${flags.join(" ") || "default order"})`, async () => {
      const records = [
        { ...environments[1]!, updated_at: "2026-12-28T13:00:00.123456Z" },
        { ...environments[0]!, updated_at: "2026-12-27T09:00:00.000Z" },
        { id: "env-3", name: "legacy", protected: false },
        { id: "env-4", name: "unrecorded", protected: false, updated_at: null },
      ];
      const { listDependencies } = mockList(records);
      const args = ["env", "list", ...flags];
      setJsonMode(false);
      const human = await captureConsole(() =>
        handleEnvCommand(parseCliArgs(args), listDependencies)
      );
      assertEquals(human, {
        stdout: [
          "staging  env-2  no active deployment  private  updated 2026-12-28T13:00:00.123456Z",
          "production  env-1  app.example.test  release release-1  shop.example.test, custom.example.test  updated 2026-12-27T09:00:00.000Z",
          "legacy  env-3  no active deployment",
          "unrecorded  env-4  no active deployment",
        ],
        stderr: [],
      });

      setJsonMode(true);
      try {
        const json = await captureConsole(() =>
          handleEnvCommand(parseCliArgs([...args, "--json"]), listDependencies)
        );
        assertEquals(json.stderr, []);
        assertEquals(JSON.parse(json.stdout.join("\n")), {
          success: true,
          command: "env",
          data: { environments: records },
        });
      } finally {
        setJsonMode(false);
      }
    });
  }

  it("documents --order for list only", () => {
    const order = envHelp.options?.find((option) => option.flag === "--order <asc|desc>");
    assertEquals(order?.subcommands, ["list"]);
  });

  for (const flag of ["--sort", "--order"]) {
    it(`rejects unknown, missing and empty ${flag} before config or HTTP`, async () => {
      for (const flags of [[flag, "created"], [flag], [flag, ""], [`${flag}=`]]) {
        const { calls, listDependencies } = mockList(environments);
        const error = await assertRejects(() =>
          handleEnvCommand(parseCliArgs(["env", "list", ...flags]), listDependencies)
        );
        assertEquals((error as { exitCode?: number }).exitCode, 2);
        assertEquals(calls, []);
      }
    });
  }

  for (const json of [false, true]) {
    for (const name of [undefined, "preview"]) {
      it(`forwards search on both pages (json=${json}, name=${name})`, async () => {
        const matches = environments.map((environment) => ({ ...environment, name: "preview" }));
        const { calls, listDependencies } = mockList(matches);
        setJsonMode(json);
        try {
          const args = ["env", "list", "--search", "prev"];
          if (name) args.push("--name", name);
          if (json) args.push("--json");
          const output = await captureConsole(() =>
            handleEnvCommand(parseCliArgs(args), listDependencies)
          );
          const params = { limit: "100", search: "prev", ...(name ? { name } : {}) };
          assertEquals(calls.slice(2), [
            { path: "/projects/linked-id/environments", params },
            { path: "/projects/linked-id/environments", params: { ...params, cursor: "env-1" } },
          ]);
          assertEquals(output.stderr, []);
          if (json) {
            assertEquals(JSON.parse(output.stdout.join("\n")), {
              success: true,
              command: "env",
              data: { environments: matches },
            });
          } else {
            assertEquals(output.stdout, [
              "preview  env-1  app.example.test  release release-1  shop.example.test, custom.example.test",
              "preview  env-2  no active deployment  private",
            ]);
          }
        } finally {
          setJsonMode(false);
        }
      });
    }
  }

  it("shows attached domains on a domain search result", async () => {
    setJsonMode(false);
    const { listDependencies } = mockList([environments[0]!]);
    const output = await captureConsole(() =>
      handleEnvCommand(
        parseCliArgs(["env", "list", "--search", "custom.example.test"]),
        listDependencies,
      )
    );
    assertEquals(output, {
      stdout: [
        "production  env-1  app.example.test  release release-1  shop.example.test, custom.example.test",
      ],
      stderr: [],
    });
  });

  it("leaves rows with empty or absent domains unchanged", async () => {
    setJsonMode(false);
    const { listDependencies } = mockList([
      { ...environments[0]!, domains: [] },
      environments[1]!,
    ]);
    const output = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "list"]), listDependencies)
    );
    assertEquals(output, {
      stdout: [
        "production  env-1  app.example.test  release release-1",
        "staging  env-2  no active deployment  private",
      ],
      stderr: [],
    });
  });

  it("preserves server domain matches when domains are absent from the response", async () => {
    const matches = [environments[1]!];
    const { calls, listDependencies } = mockList(matches);
    const output = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "list", "--search", "example.test"]), listDependencies)
    );
    assertEquals(calls.at(-1), {
      path: "/projects/linked-id/environments",
      params: { limit: "100", search: "example.test" },
    });
    assertEquals(output.stdout, ["staging  env-2  no active deployment  private"]);
  });

  it("rejects missing and empty search as usage errors before config or HTTP", async () => {
    for (const flags of [["--search"], ["--search", ""], ["--search="]]) {
      const { calls, listDependencies } = mockList(environments);
      const error = await assertRejects(() =>
        handleEnvCommand(parseCliArgs(["env", "list", ...flags]), listDependencies)
      );
      assertEquals((error as { exitCode?: number }).exitCode, 2);
      assertEquals(calls, []);
    }
  });

  for (
    const [flag, value, kept] of [
      ["--private", "true", "env-2"],
      ["--public", "false", "env-1"],
    ] as const
  ) {
    it(`sends protected=${value} on both pages for ${flag} with --search`, async () => {
      setJsonMode(false);
      const { calls, listDependencies } = mockList(environments);
      const output = await captureConsole(() =>
        handleEnvCommand(
          parseCliArgs(["env", "list", flag, "--search", "o"]),
          listDependencies,
        )
      );
      const params = { limit: "100", search: "o", protected: value };
      assertEquals(calls.slice(2), [
        { path: "/projects/linked-id/environments", params },
        { path: "/projects/linked-id/environments", params: { ...params, cursor: "env-1" } },
      ]);
      // An API that ignores the filter still yields only the requested kind.
      assertEquals(output.stdout.length, 1);
      assertStringIncludes(output.stdout[0] ?? "", kept);
    });
  }

  it("omits protected when neither --private nor --public is given", async () => {
    const { calls, listDependencies } = mockList(environments);
    await captureConsole(() => handleEnvCommand(parseCliArgs(["env", "list"]), listDependencies));
    assertEquals(calls.at(-1), {
      path: "/projects/linked-id/environments",
      params: { limit: "100", cursor: "env-1" },
    });
  });

  it("refuses --private with --public as a usage error before config or HTTP", async () => {
    const { calls, listDependencies } = mockList(environments);
    const error = await assertRejects(() =>
      handleEnvCommand(parseCliArgs(["env", "list", "--private", "--public"]), listDependencies)
    );
    assertEquals((error as { exitCode?: number }).exitCode, 2);
    assertStringIncludes(String(error), "Use either --private or --public, not both");
    assertEquals(calls, []);
  });

  it("prints environment IDs and marks only private rows across both pages", async () => {
    setJsonMode(false);
    const { calls, listDependencies } = mockList(environments);
    const output = await captureConsole(() =>
      handleEnvCommand(
        parseCliArgs(["env", "list", "--project", "selected-project", "--dir", "app"]),
        listDependencies,
      )
    );
    assertEquals(output, {
      stdout: [
        "production  env-1  app.example.test  release release-1  shop.example.test, custom.example.test",
        "staging  env-2  no active deployment  private",
      ],
      stderr: [],
    });
    assertEquals(calls, [
      { dir: "app" },
      { projectSlug: "selected-project", projectId: undefined },
      { path: "/projects/selected-project/environments", params: { limit: "100" } },
      {
        path: "/projects/selected-project/environments",
        params: { limit: "100", cursor: "env-1" },
      },
    ]);
  });

  it("preserves every API record in the JSON envelope", async () => {
    const { calls, listDependencies } = mockList(environments);
    setJsonMode(true);
    try {
      const output = await captureConsole(() =>
        handleEnvCommand(parseCliArgs(["env", "list", "--json"]), listDependencies)
      );
      assertEquals(output.stderr, []);
      assertEquals(output.stdout, [
        JSON.stringify({ success: true, command: "env", data: { environments } }, null, 2),
      ]);
      assertEquals(calls, [
        { dir: undefined },
        { projectSlug: "linked-project", projectId: "linked-id" },
        { path: "/projects/linked-id/environments", params: { limit: "100" } },
        { path: "/projects/linked-id/environments", params: { limit: "100", cursor: "env-1" } },
      ]);
    } finally {
      setJsonMode(false);
    }
  });

  it("requests the exact name and prints the matching record in both modes", async () => {
    const preview = { ...environments[0]!, name: "preview" };
    const { calls, listDependencies } = mockList([preview]);
    const args = ["env", "list", "--name", "preview"];
    const request = {
      path: "/projects/linked-id/environments",
      params: { limit: "100", name: "preview" },
    };
    setJsonMode(false);
    const human = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(args), listDependencies)
    );
    assertEquals(calls.at(-1), request);
    assertEquals(human, {
      stdout: [
        "preview  env-1  app.example.test  release release-1  shop.example.test, custom.example.test",
      ],
      stderr: [],
    });

    setJsonMode(true);
    try {
      const json = await captureConsole(() =>
        handleEnvCommand(parseCliArgs([...args, "--json"]), listDependencies)
      );
      assertEquals(calls.at(-1), request);
      assertEquals(json.stderr, []);
      assertEquals(JSON.parse(json.stdout.join("\n")), {
        success: true,
        command: "env",
        data: { environments: [preview] },
      });
    } finally {
      setJsonMode(false);
    }
  });

  it("retains every exact-name match across pages in both modes", async () => {
    const matches = environments.map((environment) => ({ ...environment, name: "preview" }));
    const { calls, listDependencies } = mockList([
      matches[0]!,
      { ...environments[0]!, id: "other", name: "Preview" },
      matches[1]!,
    ]);
    const args = ["env", "list", "--name", "preview"];
    setJsonMode(false);
    const human = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(args), listDependencies)
    );
    assertEquals(human, {
      stdout: [
        "preview  env-1  app.example.test  release release-1  shop.example.test, custom.example.test",
        "preview  env-2  no active deployment  private",
      ],
      stderr: [],
    });
    assertEquals(calls.at(-1), {
      path: "/projects/linked-id/environments",
      params: { limit: "100", name: "preview", cursor: "env-1" },
    });
    setJsonMode(true);
    try {
      const json = await captureConsole(() =>
        handleEnvCommand(parseCliArgs([...args, "--json"]), listDependencies)
      );
      assertEquals(json.stderr, []);
      assertEquals(JSON.parse(json.stdout.join("\n")), {
        success: true,
        command: "env",
        data: { environments: matches },
      });
    } finally {
      setJsonMode(false);
    }
  });

  it("matches case exactly across pages when the API ignores the name filter", async () => {
    const preview = { ...environments[1]!, name: "preview" };
    const { calls, listDependencies } = mockList([
      { ...environments[0]!, name: "Preview" },
      preview,
    ]);
    setJsonMode(false);
    const human = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "list", "--name", "preview"]), listDependencies)
    );
    assertEquals(human, { stdout: ["preview  env-2  no active deployment  private"], stderr: [] });
    assertEquals(calls.at(-1), {
      path: "/projects/linked-id/environments",
      params: { limit: "100", name: "preview", cursor: "env-1" },
    });

    setJsonMode(true);
    try {
      const json = await captureConsole(() =>
        handleEnvCommand(
          parseCliArgs(["env", "list", "--name", "missing", "--json"]),
          listDependencies,
        )
      );
      assertEquals(json.stderr, []);
      assertEquals(JSON.parse(json.stdout.join("\n")), {
        success: true,
        command: "env",
        data: { environments: [] },
      });
    } finally {
      setJsonMode(false);
    }
  });

  it("succeeds with an empty list for an unknown name", async () => {
    const { calls, listDependencies } = mockList([]);
    setJsonMode(false);
    const output = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "list", "--name", "missing"]), listDependencies)
    );
    assertEquals(calls.at(-1), {
      path: "/projects/linked-id/environments",
      params: { limit: "100", name: "missing" },
    });
    assertEquals(output, { stdout: ["No environments."], stderr: [] });
  });

  it("prints a clear empty result in both modes", async () => {
    const { listDependencies } = mockList([]);
    setJsonMode(false);
    const human = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "list"]), listDependencies)
    );
    assertEquals(human, { stdout: ["No environments."], stderr: [] });
    setJsonMode(true);
    try {
      const json = await captureConsole(() =>
        handleEnvCommand(parseCliArgs(["env", "list", "--json"]), listDependencies)
      );
      assertEquals(json.stderr, []);
      assertEquals(json.stdout.length, 1);
      assertEquals(JSON.parse(json.stdout[0]!), {
        success: true,
        command: "env",
        data: { environments: [] },
      });
    } finally {
      setJsonMode(false);
    }
  });
});

describe("veryfront env vars", () => {
  const variables = [
    {
      key: "API_URL",
      has_value: true,
      secret: false,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    },
    {
      key: "EMPTY",
      has_value: false,
      secret: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-03T00:00:00Z",
    },
  ];

  function mockVars(
    records: typeof variables,
    environments: { id: string; name: string }[] = [{ id: "env-9", name: "preview" }],
  ) {
    const calls: unknown[] = [];
    return {
      calls,
      deps: {
        resolveConfig: () =>
          Promise.resolve({
            apiUrl: "https://control.example.test/api",
            apiToken: "test-api-key",
            projectSlug: "my-project",
          }),
        createListClient: () => ({
          get<T>(path: string, params?: Record<string, string>): Promise<T> {
            calls.push({ path, params });
            if (path.endsWith("/environments")) {
              return Promise.resolve({ data: environments, page_info: { next: null } } as T);
            }
            const page = params?.cursor ? { data: records.slice(1), page_info: { next: null } } : {
              data: records.slice(0, 1),
              page_info: { next: records.length > 1 ? "c1" : null },
            };
            return Promise.resolve(page as T);
          },
        }),
      },
    };
  }

  function mockLookup(records = variables, missing = ["NOT_SET"]) {
    const { calls, deps } = mockVars([]);
    const baseClient = deps.createListClient;
    deps.createListClient = () => ({
      get<T>(path: string, params?: Record<string, string>): Promise<T> {
        if (path.endsWith("/variable-keys")) {
          calls.push({ path, params });
          return Promise.resolve({ data: records, missing } as T);
        }
        if (!path.endsWith("/environments")) throw new Error("Unexpected list request");
        return baseClient().get<T>(path, params);
      },
    });
    return { calls, deps };
  }

  it("looks up named keys and prints missing keys without values", async () => {
    setJsonMode(false);
    const { calls, deps } = mockLookup();
    const output = await captureConsole(() =>
      handleEnvCommand(
        parseCliArgs(["env", "vars", "--env", "preview", "--keys", "API_URL,EMPTY,NOT_SET"]),
        deps,
      )
    );
    assertEquals(output, {
      stdout: [
        "API_URL  2026-12-02T00:00:00Z",
        "EMPTY  no value  2026-12-03T00:00:00Z",
        "NOT_SET  missing",
      ],
      stderr: [],
    });
    assertEquals(calls, [
      { path: "/projects/my-project/environments", params: { limit: "100", name: "preview" } },
      {
        path: "/projects/my-project/environments/env-9/variable-keys",
        params: { keys: "API_URL,EMPTY,NOT_SET" },
      },
    ]);
  });

  it("returns found and missing keys in the JSON envelope", async () => {
    const { deps } = mockLookup();
    setJsonMode(true);
    try {
      const output = await captureConsole(() =>
        handleEnvCommand(
          parseCliArgs([
            "env",
            "vars",
            "--env",
            "preview",
            "--keys",
            "API_URL,EMPTY,NOT_SET",
            "--json",
          ]),
          deps,
        )
      );
      assertEquals(JSON.parse(output.stdout[0]!), {
        success: true,
        command: "env",
        data: { variables, missing: ["NOT_SET"] },
      });
      assertEquals(output.stderr, []);
    } finally {
      setJsonMode(false);
    }
  });

  it("prints missing keys when no requested key exists", async () => {
    setJsonMode(false);
    const { deps } = mockLookup([], ["NOT_SET"]);
    const output = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview", "--keys", "NOT_SET"]), deps)
    );
    assertEquals(output, { stdout: ["NOT_SET  missing"], stderr: [] });
  });

  it("rejects 101 keys before resolving config or sending any request", async () => {
    let resolved = false;
    const { calls, deps } = mockLookup();
    deps.resolveConfig = () => {
      resolved = true;
      throw new Error("Unexpected config resolution");
    };
    const keys = Array.from({ length: 101 }, (_, i) => `KEY_${i}`).join(",");
    const error = await assertRejects(() =>
      handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview", "--keys", keys]), deps)
    );
    assertStringIncludes(String(error), "100");
    assertEquals(resolved, false);
    assertEquals(calls, []);
  });

  it("accepts exactly 100 entries without listing variables", async () => {
    setJsonMode(false);
    const { calls, deps } = mockLookup([], []);
    const keys = Array.from({ length: 100 }, (_, i) => `KEY_${i}`).join(",");
    await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview", "--keys", keys]), deps)
    );
    assertEquals(calls.at(-1), {
      path: "/projects/my-project/environments/env-9/variable-keys",
      params: { keys },
    });
  });

  it("rejects a missing or blank keys argument before HTTP", async () => {
    for (const flags of [["--keys"], ["--keys", ""], ["--keys", " , "]]) {
      const { calls, deps } = mockLookup();
      await assertRejects(() =>
        handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview", ...flags]), deps)
      );
      assertEquals(calls, []);
    }
  });

  it("prints keys, no value and update time across pages", async () => {
    setJsonMode(false);
    const { calls, deps } = mockVars(variables);
    const output = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview"]), deps)
    );
    assertEquals(output, {
      stdout: ["API_URL  2026-12-02T00:00:00Z", "EMPTY  no value  2026-12-03T00:00:00Z"],
      stderr: [],
    });
    assertEquals(calls.slice(1), [
      { path: "/projects/my-project/environments/env-9/variables", params: { limit: "100" } },
      {
        path: "/projects/my-project/environments/env-9/variables",
        params: { limit: "100", cursor: "c1" },
      },
    ]);
  });

  it("requests newest-first sorting on every variable page and preserves API order", async () => {
    setJsonMode(false);
    const { calls, deps } = mockVars([...variables].reverse());
    const output = await captureConsole(() =>
      handleEnvCommand(
        parseCliArgs(["env", "vars", "--env", "preview", "--sort", "updated"]),
        deps,
      )
    );
    assertEquals(output, {
      stdout: ["EMPTY  no value  2026-12-03T00:00:00Z", "API_URL  2026-12-02T00:00:00Z"],
      stderr: [],
    });
    assertEquals(calls, [
      { path: "/projects/my-project/environments", params: { limit: "100", name: "preview" } },
      {
        path: "/projects/my-project/environments/env-9/variables",
        params: { limit: "100", sort_by: "updated_at", sort_order: "desc" },
      },
      {
        path: "/projects/my-project/environments/env-9/variables",
        params: { limit: "100", cursor: "c1", sort_by: "updated_at", sort_order: "desc" },
      },
    ]);
  });

  it("keeps the default request for explicit key sorting", async () => {
    setJsonMode(false);
    const { calls, deps } = mockVars(variables);
    await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview", "--sort", "key"]), deps)
    );
    assertEquals(calls.slice(1), [
      { path: "/projects/my-project/environments/env-9/variables", params: { limit: "100" } },
      {
        path: "/projects/my-project/environments/env-9/variables",
        params: { limit: "100", cursor: "c1" },
      },
    ]);
  });

  it("rejects invalid sorting and sorting with keys before resolving config or sending requests", async () => {
    for (
      const flags of [
        ["--sort", "updated", "--keys", "A"],
        ["--sort", "key", "--keys", "A"],
        ["--sort", "other"],
        ["--sort"],
      ]
    ) {
      const { calls, deps } = mockVars(variables);
      let resolved = false;
      deps.resolveConfig = () => {
        resolved = true;
        throw new Error("Unexpected config resolution");
      };
      const error = await assertRejects(() =>
        handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview", ...flags]), deps)
      );
      assertEquals((error as { exitCode?: number }).exitCode, 2);
      if (flags.includes("--keys")) {
        assertStringIncludes(String(error), "Choose either --sort or --keys");
      }
      assertEquals(resolved, false);
      assertEquals(calls, []);
    }
  });

  it("returns the masked rows in the JSON envelope", async () => {
    const { deps } = mockVars(variables);
    setJsonMode(true);
    try {
      const output = await captureConsole(() =>
        handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview", "--json"]), deps)
      );
      assertEquals(JSON.parse(output.stdout[0]!), {
        success: true,
        command: "env",
        data: { variables },
      });
    } finally {
      setJsonMode(false);
    }
  });

  for (const sortFlags of [[], ["--sort", "updated"]]) {
    for (const json of [false, true]) {
      it(`searches keys across every page (${sortFlags}, json=${json})`, async () => {
        const records = [variables[1]!, variables[0]!, { ...variables[0]!, key: "callback_url" }];
        const { calls, deps } = mockVars(records);
        setJsonMode(json);
        try {
          const output = await captureConsole(() =>
            handleEnvCommand(
              parseCliArgs(["env", "vars", "--env", "preview", "--search", "uRl", ...sortFlags]),
              deps,
            )
          );
          if (json) {
            assertEquals(JSON.parse(output.stdout[0]!).data, { variables: records.slice(1) });
          } else {
            assertEquals(output.stdout, [
              "API_URL  2026-12-02T00:00:00Z",
              "callback_url  2026-12-02T00:00:00Z",
            ]);
          }
          assertEquals(output.stderr, []);
          assertEquals(calls.slice(1), [
            {
              path: "/projects/my-project/environments/env-9/variables",
              params: {
                limit: "100",
                ...(sortFlags.length ? { sort_by: "updated_at", sort_order: "desc" } : {}),
              },
            },
            {
              path: "/projects/my-project/environments/env-9/variables",
              params: {
                limit: "100",
                cursor: "c1",
                ...(sortFlags.length ? { sort_by: "updated_at", sort_order: "desc" } : {}),
              },
            },
          ]);
        } finally {
          setJsonMode(false);
        }
      });
    }
  }

  it("documents search separately for vars and list", () => {
    const options = envHelp.options!.filter((option) => option.flag === "--search <text>");
    assertEquals(options.map((option) => option.subcommands), [["list"], ["vars"]]);
    assertStringIncludes(options[1]!.description, "--keys");
    assertEquals(
      envHelp.examples!.includes("veryfront env vars --env preview --search url --sort updated"),
      true,
    );
  });

  it("refuses missing and empty search before HTTP", async () => {
    for (const flags of [["--search"], ["--search", ""]]) {
      const { calls, deps } = mockVars(variables);
      await assertRejects(() =>
        handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview", ...flags]), deps)
      );
      assertEquals(calls, []);
    }
  });

  it("names the search when no variable keys match", async () => {
    const { deps } = mockVars(variables);
    const output = await captureConsole(() =>
      handleEnvCommand(
        parseCliArgs(["env", "vars", "--env", "preview", "--search", "STRIPE"]),
        deps,
      )
    );
    assertEquals(output, { stdout: ['No variables matching "STRIPE".'], stderr: [] });
  });

  it("rejects search with keys before resolving config", async () => {
    let resolved = false;
    const error = await assertRejects(() =>
      handleEnvCommand(
        parseCliArgs(["env", "vars", "--env", "preview", "--search", "url", "--keys", "API_URL"]),
        {
          resolveConfig: () => {
            resolved = true;
            throw new Error("Unexpected config resolution");
          },
        },
      )
    );
    assertStringIncludes(String(error), "Choose either --search or --keys");
    assertEquals((error as { exitCode?: number }).exitCode, 2);
    assertEquals(resolved, false);
  });

  it("prints No variables. for an empty environment", async () => {
    setJsonMode(false);
    const { deps } = mockVars([]);
    const output = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "vars", "--env", "preview"]), deps)
    );
    assertEquals(output, { stdout: ["No variables."], stderr: [] });
  });

  it("names an unknown environment", async () => {
    const { deps } = mockVars(variables, []);
    const error = await assertRejects(() =>
      handleEnvCommand(parseCliArgs(["env", "vars", "--env", "nope"]), deps)
    );
    assertStringIncludes(String(error), '"nope"');
  });
});

describe("veryfront env rename", () => {
  it("documents rename in help and usage with an example", () => {
    assertEquals(envHelp.subcommands?.includes("rename"), true);
    assertStringIncludes(envHelp.usage, "rename <name> <new-name>");
    assertEquals(envHelp.examples?.includes("veryfront env rename qa qa-2"), true);
  });

  it("documents the routing and script references affected by rename", () => {
    const notes = envHelp.notes?.join(" ") ?? "";
    assertStringIncludes(
      notes,
      "Renaming preview, staging or production stops the matching hosted URLs from resolving",
    );
    assertStringIncludes(notes, "Update --env <name> references in scripts after a rename");
  });

  const renamed = { id: "env-9", name: "staging-2", protected: false, hostname: null };
  function mockRename(
    pages: { id: string; name: string }[][] = [[{ id: "env-9", name: "preview" }]],
  ) {
    const calls: unknown[] = [];
    const deps = {
      resolveConfig: () =>
        Promise.resolve({
          apiUrl: "https://control.example.test/api",
          apiToken: "test-api-key",
          projectSlug: "my-project",
          projectId: "linked-id",
        }),
      createRenameClient: () => ({
        get<T>(path: string, params?: Record<string, string>): Promise<T> {
          calls.push({ path, params });
          const page = params?.cursor ? 1 : 0;
          return Promise.resolve(
            {
              data: pages[page],
              page_info: { next: page + 1 < pages.length ? "next" : null },
            } as T,
          );
        },
        patch<T>(path: string, body?: unknown): Promise<T> {
          calls.push({ path, body });
          return Promise.resolve(renamed as T);
        },
      }),
    };
    return { calls, deps };
  }

  it("looks up the exact name and patches only the name in the linked project", async () => {
    setJsonMode(false);
    const { calls, deps } = mockRename([[{ id: "other", name: "preview-other" }, {
      id: "env-9",
      name: "preview",
    }]]);
    const output = await captureConsole(() =>
      handleEnvCommand(parseCliArgs(["env", "rename", "preview", "staging-2"]), deps)
    );
    assertEquals(calls, [
      { path: "/projects/linked-id/environments", params: { limit: "100", name: "preview" } },
      { path: "/projects/linked-id/environments/env-9", body: { name: "staging-2" } },
    ]);
    assertEquals(output, {
      stdout: ['Renamed environment "preview" to "staging-2" (env-9).'],
      stderr: [],
    });
  });

  it("returns the API environment object in JSON and uses the selected project", async () => {
    const { calls, deps } = mockRename();
    setJsonMode(true);
    try {
      const output = await captureConsole(() =>
        handleEnvCommand(
          parseCliArgs([
            "env",
            "rename",
            "preview",
            "staging-2",
            "--project",
            "selected",
            "--json",
          ]),
          deps,
        )
      );
      assertEquals(JSON.parse(output.stdout[0]!), {
        success: true,
        command: "env",
        data: { environment: renamed },
      });
      assertEquals(output.stderr, []);
      assertEquals(calls[1], {
        path: "/projects/selected/environments/env-9",
        body: { name: "staging-2" },
      });
    } finally {
      setJsonMode(false);
    }
  });

  it("rejects missing and duplicate names across pages without updating, naming duplicate IDs", async () => {
    for (
      const pages of [[[]], [[{ id: "env-1", name: "preview" }], [{
        id: "env-2",
        name: "preview",
      }]]]
    ) {
      const { calls, deps } = mockRename(pages);
      const error = await assertRejects(() =>
        handleEnvCommand(parseCliArgs(["env", "rename", "preview", "staging-2"]), deps)
      );
      assertStringIncludes(String(error), '"preview"');
      if (pages.length > 1) {
        assertStringIncludes(String(error), "env-1");
        assertStringIncludes(String(error), "env-2");
      } else assertStringIncludes(String(error), "not found");
      assertEquals(calls.length, pages.length);
    }
  });

  it("rejects empty names, missing arguments, extra arguments and unknown flags before config or HTTP", async () => {
    for (
      const args of [["preview", ""], ["preview", "   "], ["", "staging-2"], ["preview"], [], [
        "preview",
        "staging-2",
        "extra",
      ], ["preview", "staging-2", "--typo"]]
    ) {
      const { calls, deps } = mockRename();
      let resolved = false;
      deps.resolveConfig = () => {
        resolved = true;
        throw new Error("Unexpected config resolution");
      };
      const error = await assertRejects(() =>
        handleEnvCommand(parseCliArgs(["env", "rename", ...args]), deps)
      );
      assertEquals((error as { exitCode?: number }).exitCode, 2);
      assertEquals(resolved, false);
      assertEquals(calls, []);
    }
  });
});

describe("veryfront env vars set", () => {
  const args = ["env", "vars", "set", "LOG_LEVEL", "--env", "preview"];

  function fixture(
    names = ["preview-old", "preview"],
    problem?: string,
    stdin?: string,
    interactive = false,
  ) {
    const calls: unknown[] = [];
    const bytes = new TextEncoder().encode(stdin);
    const chunks = [bytes.slice(0, 2), bytes.slice(2)];
    const deps = {
      resolveConfig: dependencies.resolveConfig,
      isInteractive: () => interactive,
      getStdinReader: () => {
        if (stdin === undefined) throw new Error("Unexpected stdin read");
        return {
          read: () => Promise.resolve({ done: chunks.length === 0, value: chunks.shift() }),
          releaseLock: () => {},
        };
      },
      transport: ((input, init) => {
        const { method, body } = observeFetchRequestInit(init);
        const url = new URL(String(input));
        calls.push([method, url.pathname + url.search, body]);
        if (method === "GET") {
          return Promise.resolve(Response.json({
            data: names.map((name, i) => ({ id: `env-${i}`, name })),
          }));
        }
        return Promise.resolve(
          problem
            ? Response.json({ detail: problem }, { status: 503 })
            : Response.json({ key: "LOG_LEVEL", value: "debug" }),
        );
      }) satisfies typeof fetch,
    };
    const run = (argv: string[]) => handleEnvCommand(parseCliArgs(argv), deps);
    return { calls, run };
  }

  for (const pipe of [false, true]) {
    it(`writes once from ${pipe ? "stdin" : "--value"} without printing the value`, async () => {
      const { calls, run } = fixture(undefined, undefined, pipe ? "debug\r\n" : undefined);
      const output = await captureConsole(() =>
        run([...args, "--project", "app", ...(pipe ? [] : ["--value", "debug"])])
      );
      assertEquals(calls, [
        ["GET", "/api/projects/app/environments?limit=100&name=preview", undefined],
        ["PUT", "/api/projects/app/environments/env-1/variables/LOG_LEVEL", '{"value":"debug"}'],
      ]);
      assertEquals(output, { stdout: ["Set LOG_LEVEL in preview."], stderr: [] });
    });
  }

  it("preserves multiline input and returns only the key and environment id in JSON", async () => {
    const { calls, run } = fixture(undefined, undefined, " α\nsecond line \n");
    setJsonMode(true);
    try {
      const output = await captureConsole(() => run([...args, "--json"]));
      assertEquals(calls[1], [
        "PUT",
        "/api/projects/my-project/environments/env-1/variables/LOG_LEVEL",
        JSON.stringify({ value: " α\nsecond line " }),
      ]);
      assertEquals(output.stderr, []);
      assertEquals(JSON.parse(output.stdout.join("")), {
        success: true,
        command: "env",
        data: { key: "LOG_LEVEL", environment_id: "env-1" },
      });
    } finally {
      setJsonMode(false);
    }
  });

  for (
    const [names, message] of [
      [["preview-old"], 'Environment "preview" not found in project my-project.'],
      [
        ["preview", "preview"],
        'Found 2 environments named "preview". Choose a unique environment name.',
      ],
    ] as const
  ) {
    it(message, async () => {
      const { calls, run } = fixture([...names]);
      await assertRejects(() => run([...args, "--value", "debug"]), Error, message);
      assertEquals(calls.length, 1);
    });
  }

  it("shows problem detail without echoing the value or retrying the write", async () => {
    const { calls, run } = fixture(undefined, "Cannot store debug right now.");
    const error = await assertRejects(() => run([...args, "--value", "debug"]));
    assertInstanceOf(error, Error);
    assertEquals(error.message, "Environment variable write failed (HTTP 503).");
    assertEquals(calls.length, 2);
  });

  for (const value of ["", "   ", "-debug"]) {
    it(`accepts a literal flag payload ${JSON.stringify(value)}`, async () => {
      const { calls, run } = fixture();
      await captureConsole(() => run([...args, `--value=${value}`]));
      assertEquals(calls[1], [
        "PUT",
        "/api/projects/my-project/environments/env-1/variables/LOG_LEVEL",
        JSON.stringify({ value }),
      ]);
    });
  }

  for (const value of ['a"b\nSECRET', "e"]) {
    it(`suppresses a problem that echoes ${JSON.stringify(value)}`, async () => {
      const { calls, run } = fixture(undefined, `Invalid body ${JSON.stringify({ value })}`);
      const error = await assertRejects(() => run([...args, "--value", value]));
      assertInstanceOf(error, Error);
      assertEquals(error.message, "Environment variable write failed (HTTP 503).");
      assertEquals((error as Error & { status: number }).status, 503);
      assertEquals(calls.length, 2);
    });
  }

  it("preserves a problem detail that does not contain the value", async () => {
    const { run } = fixture(undefined, "Service unavailable");
    await assertRejects(() => run([...args, "--value", "debug"]), Error, "Service unavailable");
  });

  it("requires a flag or pipe in a terminal without reading stdin", async () => {
    const { calls, run } = fixture(undefined, undefined, undefined, true);
    await assertRejects(() => run(args), VeryfrontError, "Provide a value");
    assertEquals(calls.length, 1);
  });

  it("refuses empty stdin without a write", async () => {
    const { calls, run } = fixture(undefined, undefined, "");
    await assertRejects(() => run(args), VeryfrontError, "Provide a value");
    assertEquals(calls.length, 1);
  });

  it("rejects malformed writes before making any request", async () => {
    const { calls, run } = fixture();
    for (
      const argv of [
        ["env", "vars", "set", "--env", "preview"],
        [...args, "extra"],
        [...args, "--keys", "OTHER"],
        [...args, "--value"],
        ["env", "vars", "set", "..", "--env", "preview", "--value", "debug"],
      ]
    ) {
      await assertRejects(() => run(argv), VeryfrontError);
    }
    assertEquals(calls, []);
  });
});

describe("veryfront env vars rename", () => {
  const args = ["env", "vars", "rename", "LOG_LEVEL", "APP_LOG_LEVEL", "--env", "preview"];

  function fixture(
    names = ["preview-old", "preview"],
    problem?: { status: number; detail: string },
  ) {
    const calls: unknown[] = [];
    const transport = ((input, init) => {
      const url = new URL(String(input));
      const { method, body } = observeFetchRequestInit(init);
      calls.push([method, url.pathname + url.search, body]);
      if (method === "GET") {
        return Promise.resolve(Response.json({
          data: names.map((name, i) => ({ id: `env-${i}`, name })),
        }));
      }
      return Promise.resolve(
        problem
          ? Response.json({ detail: problem.detail }, { status: problem.status })
          : Response.json({ key: "APP_LOG_LEVEL", value: "debug-secret" }),
      );
    }) satisfies typeof fetch;
    const deps = {
      resolveConfig: dependencies.resolveConfig,
      transport,
    };
    const run = (argv: string[]) => handleEnvCommand(parseCliArgs(argv), deps);
    return { calls, run };
  }

  it("patches only new_key and prints both keys without the value", async () => {
    setJsonMode(false);
    const { calls, run } = fixture();
    const output = await captureConsole(() => run([...args, "--project", "app"]));
    assertEquals(calls, [
      ["GET", "/api/projects/app/environments?limit=100&name=preview", undefined],
      [
        "PATCH",
        "/api/projects/app/environments/env-1/variables/LOG_LEVEL",
        '{"new_key":"APP_LOG_LEVEL"}',
      ],
    ]);
    assertEquals(output, {
      stdout: ['Renamed LOG_LEVEL to APP_LOG_LEVEL in "preview".'],
      stderr: [],
    });
  });

  it("renames an existing nonstandard key with an encoded path segment", async () => {
    setJsonMode(false);
    const { calls, run } = fixture();
    await captureConsole(() =>
      run(["env", "vars", "rename", "APP-REGION/x", "APP_REGION", "--env", "preview"])
    );
    assertEquals(calls[1], [
      "PATCH",
      "/api/projects/my-project/environments/env-1/variables/APP-REGION%2Fx",
      '{"new_key":"APP_REGION"}',
    ]);
  });

  it("returns both keys and the environment id in the JSON envelope", async () => {
    const { run } = fixture();
    setJsonMode(true);
    try {
      const output = await captureConsole(() => run([...args, "--json"]));
      assertEquals(output.stderr, []);
      const stdout = output.stdout.join("");
      assertEquals(stdout.includes("debug-secret"), false);
      assertEquals(JSON.parse(stdout), {
        success: true,
        command: "env",
        data: { key: "LOG_LEVEL", new_key: "APP_LOG_LEVEL", environment_id: "env-1" },
      });
    } finally {
      setJsonMode(false);
    }
  });

  for (
    const [names, message] of [
      [["preview-old"], 'Environment "preview" not found in project my-project.'],
      [
        ["preview", "preview"],
        'Found 2 environments named "preview". Choose a unique environment name.',
      ],
    ] as const
  ) {
    it(message, async () => {
      const { calls, run } = fixture([...names]);
      await assertRejects(() => run(args), Error, message);
      assertEquals(calls.length, 1);
    });
  }

  it("shows the problem detail for an existing target key and does not retry", async () => {
    const { calls, run } = fixture(undefined, {
      status: 409,
      detail: "Environment variable APP_LOG_LEVEL already exists",
    });
    await assertRejects(
      () => run(args),
      Error,
      "Environment variable APP_LOG_LEVEL already exists",
    );
    assertEquals(calls.length, 2);
  });

  it("rejects malformed renames before making any request", async () => {
    const { calls, run } = fixture();
    for (
      const argv of [
        ["env", "vars", "rename", "LOG_LEVEL", "--env", "preview"],
        [...args, "extra"],
        [...args, "--keys", "OTHER"],
        ["env", "vars", "rename", "LOG_LEVEL", "APP_LOG_LEVEL"],
        ["env", "vars", "rename", "LOG_LEVEL", "1BAD", "--env", "preview"],
        ["env", "vars", "rename", "..", "APP_LOG_LEVEL", "--env", "preview"],
        ["env", "vars", "unknown", "LOG_LEVEL", "--env", "preview"],
      ]
    ) {
      await assertRejects(() => run(argv), VeryfrontError);
    }
    assertEquals(calls, []);
  });

  it("documents rename in help and examples", () => {
    assertEquals(envHelp.nestedSubcommands?.vars, ["get", "set", "rename", "delete"]);
    assertStringIncludes(envHelp.usage, "env vars rename <KEY> <NEW_KEY> --env <name>");
    assertEquals(
      envHelp.examples?.includes("veryfront env vars rename LOG_LEVEL APP_LOG_LEVEL --env preview"),
      true,
    );
  });
});

describe("veryfront env vars get", () => {
  const args = ["env", "vars", "get", "LOG_LEVEL", "--env", "preview"];
  const row = {
    key: "LOG_LEVEL",
    has_value: true,
    value: "********",
    created_at: "2026-01-02T03:04:05.000Z",
    updated_at: "2026-02-03T04:05:06.000Z",
  };

  function fixture(body: unknown, status = 200) {
    const calls: string[] = [];
    const transport = ((input, init) => {
      const url = new URL(String(input));
      calls.push(`${init?.method} ${url.pathname}${url.search}`);
      return Promise.resolve(
        calls.length === 1
          ? Response.json({
            data: [{ id: "old", name: "preview-old" }, { id: "env-1", name: "preview" }],
          })
          : Response.json(body, { status }),
      );
    }) satisfies typeof fetch;
    const run = (argv = args) =>
      handleEnvCommand(parseCliArgs(argv), {
        resolveConfig: dependencies.resolveConfig,
        transport,
      });
    return { calls, run };
  }

  it("documents get in help with a JSON example", () => {
    assertStringIncludes(envHelp.usage, "env vars get <KEY> --env <name>");
    assertEquals(
      envHelp.examples?.includes("veryfront env vars get LOG_LEVEL --env preview --json"),
      true,
    );
  });

  it("reads just the requested key in the exact environment and prints stored metadata", async () => {
    const { calls, run } = fixture({ ...row, key: "LOG-LEVEL/x" });
    const output = await captureConsole(() =>
      run(["env", "vars", "get", "LOG-LEVEL/x", "--env", "preview", "--project", "app"])
    );
    assertEquals(calls, [
      "GET /api/projects/app/environments?limit=100&name=preview",
      "GET /api/projects/app/environments/env-1/variables/LOG-LEVEL%2Fx",
    ]);
    assertEquals(output, {
      stdout: [
        "LOG-LEVEL/x  has_value=true  value=********  created_at=2026-01-02T03:04:05.000Z  updated_at=2026-02-03T04:05:06.000Z",
      ],
      stderr: [],
    });
  });

  it("returns only the masked fields in the env JSON envelope", async () => {
    const { run } = fixture({ ...row, id: "variable-id", secret: true, extra: "unexpected" });
    setJsonMode(true);
    try {
      const output = await captureConsole(() => run([...args, "--json"]));
      assertEquals(output.stderr, []);
      assertEquals(JSON.parse(output.stdout.join("")), {
        success: true,
        command: "env",
        data: row,
      });
    } finally {
      setJsonMode(false);
    }
  });

  it("distinguishes an empty stored variable from a missing key without inventing timestamps", async () => {
    const { run } = fixture({ key: row.key, has_value: false, value: row.value });
    assertEquals(await captureConsole(run), {
      stdout: ["LOG_LEVEL  has_value=false  value=********"],
      stderr: [],
    });
  });

  it("propagates the missing variable error without printing a row", async () => {
    const { run } = fixture({ detail: "Environment variable not found" }, 404);
    const output = await captureConsole(async () => {
      await assertRejects(run, Error, "Environment variable not found");
    });
    assertEquals(output, { stdout: [], stderr: [] });
  });

  it("rejects unmasked or mismatched rows without echoing their contents", async () => {
    for (const field of ["value", "key", "created_at"]) {
      const { run } = fixture({ ...row, [field]: "unexpected" });
      const output = await captureConsole(async () => {
        const error = await assertRejects(run, Error);
        assertInstanceOf(error, Error);
        assertEquals(error.message, "Invalid masked environment variable response.");
      });
      assertEquals(output, { stdout: [], stderr: [] });
    }
  });

  it("rejects missing or extra arguments and list or write flags before requests", async () => {
    const { calls, run } = fixture(row);
    for (
      const argv of [
        ["env", "vars", "get", "--env", "preview"],
        ["env", "vars", "get", "LOG_LEVEL"],
        ["env", "vars", "get", "..", "--env", "preview"],
        [...args, "extra"],
        [...args, "--keys", "OTHER"],
        [...args, "--value", "unused"],
      ]
    ) {
      await assertRejects(() => run(argv), VeryfrontError);
    }
    assertEquals(calls, []);
  });
});
