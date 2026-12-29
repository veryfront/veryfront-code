import {
  chooseCloudProject,
  useExistingProviderKey,
} from "../../../../cli/shared/cloud-project.ts";
import { readProjectLink } from "../../../../cli/shared/project-link.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { deleteEnv, deleteHostSecret, getEnv, setEnv } from "#cli/process-env";
import {
  _resetEnvironmentConfig,
  getEnvironmentConfig,
  refreshEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { saveSharedProjectAssociation } from "../../../../cli/shared/project-link.ts";
import { applyRuntimeAuthContext } from "../../../../cli/shared/runtime-auth.ts";
import { parse } from "#veryfront/compat/std/dotenv.ts";
import { __resetEnvLoaderForTests, loadAdditionalEnv } from "#veryfront/utils/env-loader.ts";

it("persists only association while preserving existing configuration", async () => {
  const directory = await makeTempDirWithOptions();
  try {
    await Deno.writeTextFile(
      `${directory}/veryfront.json`,
      JSON.stringify({ projects: ["other"], apiToken: "legacy-secret" }),
    );
    await saveSharedProjectAssociation(directory, "demo");
    assertEquals(JSON.parse(await Deno.readTextFile(`${directory}/veryfront.json`)), {
      projects: ["other"],
      apiToken: "legacy-secret",
      projectSlug: "demo",
    });
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

it("refuses association writes through a veryfront.json symlink", async () => {
  const directory = await makeTempDirWithOptions();
  try {
    await Deno.writeTextFile(`${directory}/outside.json`, "{}");
    await Deno.symlink(`${directory}/outside.json`, `${directory}/veryfront.json`);
    let rejected = false;
    try {
      await saveSharedProjectAssociation(directory, "demo");
    } catch {
      rejected = true;
    }
    assertEquals(rejected, true);
    assertEquals(await Deno.readTextFile(`${directory}/outside.json`), "{}");
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

it("retains the write failure and cleans its temporary association", async () => {
  const directory = await makeTempDirWithOptions();
  const originalRename = Deno.rename;
  const failure = new Error("association rename failed");
  try {
    Deno.rename = (() => Promise.reject(failure)) as typeof Deno.rename;
    let caught: unknown;
    try {
      await saveSharedProjectAssociation(directory, "demo");
    } catch (error) {
      caught = error;
    }
    assertEquals(caught, failure);
    assertEquals(await Array.fromAsync(Deno.readDir(directory)), []);
  } finally {
    Deno.rename = originalRename;
    await Deno.remove(directory, { recursive: true });
  }
});

it("preserves the original failure when temporary cleanup also fails", async () => {
  const directory = await makeTempDirWithOptions();
  const originalRename = Deno.rename;
  const originalRemove = Deno.remove;
  const failure = new Error("association rename failed");
  const cleanupFailure = new Error("association cleanup failed");
  try {
    Deno.rename = (() => Promise.reject(failure)) as typeof Deno.rename;
    Deno.remove = (() => Promise.reject(cleanupFailure)) as typeof Deno.remove;
    let caught: unknown;
    try {
      await saveSharedProjectAssociation(directory, "demo");
    } catch (error) {
      caught = error;
    }
    assertEquals(caught instanceof AggregateError, true);
    assertEquals((caught as AggregateError).cause, failure);
    assertEquals((caught as AggregateError).errors, [failure, cleanupFailure]);
  } finally {
    Deno.rename = originalRename;
    Deno.remove = originalRemove;
    await Deno.remove(directory, { recursive: true });
  }
});

it("offers model sources and skips Cloud setup on Later", async () => {
  const { chooseCloudProject } = await import("../../../../cli/shared/cloud-project.ts");
  const directory = await makeTempDirWithOptions();
  const prompts: Array<{ question: string; labels: string[] }> = [];
  const printed: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => void printed.push(args.map(String).join(" "));
  try {
    const choice = await chooseCloudProject(directory, (question, options) => {
      prompts.push({ question, labels: options.map((option) => option.label) });
      return Promise.resolve("later");
    });
    // Only the caller knows whether inference is already configured (a key in
    // .env), so the caller, not this prompt, says what the reader needs next.
    assertEquals(choice, "declined");
    assertEquals(printed, []);
    assertEquals(prompts, [{
      question: "How should your agent get a model?",
      labels: ["Veryfront Cloud", "My own key", "Later"],
    }]);
    assertEquals(await Array.fromAsync(Deno.readDir(directory)), []);
  } finally {
    console.log = originalLog;
    await Deno.remove(directory, { recursive: true });
  }
});

it("describes Cloud funding as an account selection", async () => {
  await chooseCloudProject("unused", (_question, options) => {
    assertEquals(
      options[0]?.description,
      "Use credits or your account's selected OpenAI or Anthropic key",
    );
    return Promise.resolve("later");
  });
});

it("asks new or existing project only after choosing Veryfront Cloud", async () => {
  const { chooseCloudProject } = await import("../../../../cli/shared/cloud-project.ts");
  const prompts: Array<{ question: string; labels: string[] }> = [];
  const choice = await chooseCloudProject("unused", (question, options) => {
    prompts.push({ question, labels: options.map((option) => option.label) });
    return Promise.resolve(prompts.length === 1 ? "cloud" : null);
  });
  assertEquals(choice, "cancelled");
  assertEquals(prompts, [
    {
      question: "How should your agent get a model?",
      labels: ["Veryfront Cloud", "My own key", "Later"],
    },
    {
      question: "Choose a cloud project:",
      labels: ["Create a new cloud project", "Use an existing cloud project"],
    },
  ]);
});

it("creates a cloud project without uploading local source", async () => {
  await withCloudSetup(async (directory, requests) => {
    await withMockFetch(
      ((_input: RequestInfo | URL, init?: RequestInit) => {
        assertEquals(init?.signal instanceof AbortSignal, true);
        requests.push({ url: String(_input), method: init?.method ?? "GET" });
        return Promise.resolve(Response.json({ id: "cloud-new" }, { status: 201 }));
      }) as typeof fetch,
      async () => {
        const answers: Record<string, string> = {
          "How should your agent get a model?": "cloud",
          "Choose a cloud project:": "new",
        };
        const choice = await chooseCloudProject(
          directory,
          (question) => Promise.resolve(requests.length ? null : answers[question] ?? null),
        );
        assertEquals(choice, "linked");
      },
    );
    assertEquals(requests.map((request) => [new URL(request.url).pathname, request.method]), [[
      "/projects",
      "POST",
    ]]);
    assertEquals(JSON.parse(await Deno.readTextFile(`${directory}/veryfront.json`)), {
      projectSlug: "local-app",
      apiUrl: "https://api.veryfront.com",
    });
    assertEquals((await readProjectLink(directory))?.projectId, "cloud-new");
  });
});

it("lists every cloud project page and saves the selected canonical identity", async () => {
  await withCloudSetup(async (directory, requests) => {
    await withMockFetch(
      ((input: RequestInfo | URL, init?: RequestInit) => {
        assertEquals(init?.signal instanceof AbortSignal, true);
        const url = new URL(String(input));
        requests.push({ url: url.href, method: init?.method ?? "GET" });
        return Promise.resolve(Response.json(
          url.searchParams.has("cursor")
            ? {
              data: [{ id: "cloud-second", slug: "shared-app", name: "Shared app" }],
              page_info: {},
            }
            : {
              data: [{ id: "cloud-first", slug: "first-app" }],
              page_info: { next: "next-page" },
            },
        ));
      }) as typeof fetch,
      async () => {
        await chooseCloudProject(directory, (question, options) => {
          if (question === "How should your agent get a model?") return Promise.resolve("cloud");
          if (question === "Choose a cloud project:") return Promise.resolve("existing");
          assertEquals(options.map((option) => option.value), ["cloud-first", "cloud-second"]);
          return Promise.resolve("cloud-second");
        });
      },
    );
    assertEquals(requests.length, 2);
    assertEquals(new URL(requests[1]!.url).searchParams.get("cursor"), "next-page");
    assertEquals(JSON.parse(await Deno.readTextFile(`${directory}/veryfront.json`)), {
      projectSlug: "shared-app",
      apiUrl: "https://api.veryfront.com",
    });
    assertEquals((await readProjectLink(directory))?.projectId, "cloud-second");
  });
});

it("leaves local source unassociated when the cloud project list is empty", async () => {
  await withCloudSetup(async (directory) => {
    await withMockFetch(
      (() => Promise.resolve(Response.json({ data: [], page_info: {} }))) as typeof fetch,
      async () => {
        const error = await assertRejects(
          () =>
            chooseCloudProject(
              directory,
              (question) =>
                Promise.resolve(
                  question === "How should your agent get a model?" ? "cloud" : "existing",
                ),
            ),
          Error,
          "No cloud projects found",
        );
        assert(error instanceof Error);
        // `veryfront push` publishes the source; creating a project here does not.
        assert(!error.message.includes("veryfront push"), error.message);
        assert(error.message.includes('"Create a new cloud project"'), error.message);
      },
    );
    assertEquals(await readProjectLink(directory), null);
    assertEquals((await Array.fromAsync(Deno.readDir(directory))).map((entry) => entry.name), [
      "package.json",
    ]);
  });
});

it("keeps the local project unassociated when cloud project selection is cancelled", async () => {
  await withCloudSetup(async (directory) => {
    await withMockFetch(
      (() =>
        Promise.resolve(
          Response.json({ data: [{ id: "cloud-one", slug: "shared" }], page_info: {} }),
        )) as typeof fetch,
      async () => {
        const answers: Record<string, string> = {
          "How should your agent get a model?": "cloud",
          "Choose a cloud project:": "existing",
        };
        const choice = await chooseCloudProject(
          directory,
          (question) => Promise.resolve(answers[question] ?? null),
        );
        assertEquals(choice, "cancelled");
      },
    );
    assertEquals(await readProjectLink(directory), null);
    assertEquals((await Array.fromAsync(Deno.readDir(directory))).map((entry) => entry.name), [
      "package.json",
    ]);
  });
});

async function withCloudSetup(
  action: (directory: string, requests: Array<{ url: string; method: string }>) => Promise<void>,
) {
  const directory = await makeTempDirWithOptions();
  const saved = getEnv("VERYFRONT_API_TOKEN");
  try {
    setEnv("VERYFRONT_API_TOKEN", "host-only-token");
    _resetEnvironmentConfig();
    await Deno.writeTextFile(`${directory}/package.json`, JSON.stringify({ name: "local-app" }));
    await action(directory, []);
  } finally {
    if (saved === undefined) deleteEnv("VERYFRONT_API_TOKEN");
    else setEnv("VERYFRONT_API_TOKEN", saved);
    _resetEnvironmentConfig();
    await Deno.remove(directory, { recursive: true });
  }
}

for (const mode of ["new", "existing"]) {
  it(`bounds cloud ${mode === "new" ? "reservation" : "listing"} and leaves setup retryable`, async () => {
    await withCloudSetup(async (directory) => {
      await withMockFetch((_input, init) => {
        if (!init?.signal) throw new Error("unbounded onboarding request");
        return new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        });
      }, async () => {
        await assertRejects(
          () =>
            chooseCloudProject(directory, (question) =>
              Promise.resolve(
                question === "How should your agent get a model?" ? "cloud" : mode,
              ), { timeoutMs: 5 }),
          Error,
          "timed out",
        );
      });
      assertEquals(await readProjectLink(directory), null);
    });
  });
}

it("writes an own key and turns Cloud off without replacing existing values or linking", async () => {
  const directory = await makeTempDirWithOptions();
  const previousKey = getEnv("OPENAI_API_KEY");
  const previousLayer = getEnv("VERYFRONT_SERVICE_LAYER");
  try {
    deleteEnv("VERYFRONT_SERVICE_LAYER");
    await Deno.writeTextFile(`${directory}/.env`, "# Existing config\nAPP_NAME=demo\n");
    refreshEnvironmentConfig();
    const choice = await chooseCloudProject(directory, (question, options) => {
      if (question === "How should your agent get a model?") return Promise.resolve("key");
      assertEquals(options.some((option) => option.value === "OPENAI_API_KEY"), true);
      return Promise.resolve("OPENAI_API_KEY");
    }, {
      promptForEnvVars: (variables) => {
        assertEquals(variables.map((variable) => variable.name), ["OPENAI_API_KEY"]);
        assertEquals(variables[0]?.sensitive, true);
        return Promise.resolve({
          envContent: 'OPENAI_API_KEY="<API_KEY>"\n',
          envExampleContent: "",
          values: { OPENAI_API_KEY: "<API_KEY>" },
        });
      },
    });
    assertEquals(choice, "key");
    assertEquals(
      await Deno.readTextFile(`${directory}/.env`),
      '# Existing config\nAPP_NAME=demo\nOPENAI_API_KEY="<API_KEY>"\nVERYFRONT_SERVICE_LAYER=local\n',
    );
    assertEquals(await readProjectLink(directory), null);
    assertEquals(getEnvironmentConfig().openaiApiKey, "<API_KEY>");
    assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), "local");
  } finally {
    _resetEnvironmentConfig();
    if (previousKey === undefined) deleteEnv("OPENAI_API_KEY");
    else setEnv("OPENAI_API_KEY", previousKey);
    if (previousLayer === undefined) deleteEnv("VERYFRONT_SERVICE_LAYER");
    else setEnv("VERYFRONT_SERVICE_LAYER", previousLayer);
    await Deno.remove(directory, { recursive: true });
  }
});

for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "MISTRAL_API_KEY"]) {
  it(`preserves an existing ${name} without rewriting .env`, async () => {
    const directory = await makeTempDirWithOptions();
    const previous = getEnv(name);
    const previousLayer = getEnv("VERYFRONT_SERVICE_LAYER");
    const content = `${name}="<API_KEY>"\nVERYFRONT_SERVICE_LAYER=local\nAPP_NAME=demo\n`;
    try {
      await Deno.writeTextFile(`${directory}/.env`, content);
      const choice = await chooseCloudProject(
        directory,
        (question) =>
          Promise.resolve(question === "How should your agent get a model?" ? "key" : name),
        {
          promptForEnvVars: (_variables, options) => {
            assertEquals(options?.prefilledValues, { [name]: "<API_KEY>" });
            return Promise.resolve({
              envContent: "",
              envExampleContent: "",
              values: options!.prefilledValues!,
            });
          },
        },
      );
      assertEquals(choice, "key");
      assertEquals(getEnv(name), "<API_KEY>");
      assertEquals(await Deno.readTextFile(`${directory}/.env`), content);
    } finally {
      if (previous === undefined) deleteEnv(name);
      else setEnv(name, previous);
      if (previousLayer === undefined) deleteEnv("VERYFRONT_SERVICE_LAYER");
      else setEnv("VERYFRONT_SERVICE_LAYER", previousLayer);
      _resetEnvironmentConfig();
      await Deno.remove(directory, { recursive: true });
    }
  });
}

it("leaves .env untouched when the key is skipped", async () => {
  const directory = await makeTempDirWithOptions();
  try {
    const choice = await chooseCloudProject(
      directory,
      (question) =>
        Promise.resolve(
          question === "How should your agent get a model?" ? "key" : "OPENAI_API_KEY",
        ),
      {
        promptForEnvVars: () =>
          Promise.resolve({ envContent: "", envExampleContent: "", values: {} }),
      },
    );
    assertEquals(choice, "declined");
    assertEquals(await Array.fromAsync(Deno.readDir(directory)), []);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

it("refuses own-key writes through a .env symbolic link", async () => {
  const directory = await makeTempDirWithOptions();
  try {
    await Deno.writeTextFile(`${directory}/outside`, "APP_NAME=demo\n");
    await Deno.symlink(`${directory}/outside`, `${directory}/.env`);
    await assertRejects(
      () =>
        chooseCloudProject(directory, (question) =>
          Promise.resolve(
            question === "How should your agent get a model?" ? "key" : "OPENAI_API_KEY",
          )),
      Error,
      "symbolic link",
    );
    assertEquals(await Deno.readTextFile(`${directory}/outside`), "APP_NAME=demo\n");
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

it("keeps an own key direct when a stored Veryfront login exists", async () => {
  const directory = await makeTempDirWithOptions();
  const saved = ["OPENAI_API_KEY", "VERYFRONT_SERVICE_LAYER", "VERYFRONT_API_TOKEN"].map((
    name,
  ) => [name, getEnv(name)] as const);
  try {
    deleteEnv("VERYFRONT_SERVICE_LAYER");
    deleteEnv("VERYFRONT_API_TOKEN");
    await chooseCloudProject(
      directory,
      (question) =>
        Promise.resolve(
          question === "How should your agent get a model?" ? "key" : "OPENAI_API_KEY",
        ),
      {
        promptForEnvVars: () =>
          Promise.resolve({
            envContent: "",
            envExampleContent: "",
            values: { OPENAI_API_KEY: "<API_KEY>" },
          }),
      },
    );
    // dev applies the stored login after this prompt; it must not turn Cloud back on.
    const context = await applyRuntimeAuthContext({
      apiToken: "stored-login",
      apiTokenSource: "token-store",
    });
    assertEquals(context.serviceLayer, "local");
    assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), "local");
    // A later start reads the choice back from .env.
    assertEquals(
      parse(await Deno.readTextFile(`${directory}/.env`)).VERYFRONT_SERVICE_LAYER,
      "local",
    );
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    deleteHostSecret("VERYFRONT_API_TOKEN");
    _resetEnvironmentConfig();
    await Deno.remove(directory, { recursive: true });
  }
});

it("persists local mode over a blank service layer in .env", async () => {
  const directory = await makeTempDirWithOptions();
  const saved = ["OPENAI_API_KEY", "VERYFRONT_SERVICE_LAYER"].map((name) =>
    [name, getEnv(name)] as const
  );
  try {
    deleteEnv("VERYFRONT_SERVICE_LAYER");
    await Deno.writeTextFile(`${directory}/.env`, "VERYFRONT_SERVICE_LAYER=\n");
    await chooseCloudProject(
      directory,
      (question) =>
        Promise.resolve(
          question === "How should your agent get a model?" ? "key" : "OPENAI_API_KEY",
        ),
      {
        promptForEnvVars: () =>
          Promise.resolve({
            envContent: "",
            envExampleContent: "",
            values: { OPENAI_API_KEY: "<API_KEY>" },
          }),
      },
    );
    assertEquals(
      parse(await Deno.readTextFile(`${directory}/.env`)).VERYFRONT_SERVICE_LAYER,
      "local",
    );
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    _resetEnvironmentConfig();
    await Deno.remove(directory, { recursive: true });
  }
});

for (const origin of ["env-file", "shell"]) {
  it(`choosing Cloud removes a saved own-key local mode (${origin} value)`, async () => {
    const previous = getEnv("VERYFRONT_SERVICE_LAYER");
    try {
      await withCloudSetup(async (directory) => {
        await Deno.writeTextFile(
          `${directory}/.env`,
          "APP_NAME=demo\nVERYFRONT_SERVICE_LAYER=local\n",
        );
        deleteEnv("VERYFRONT_SERVICE_LAYER");
        if (origin === "env-file") await loadAdditionalEnv({ cwd: directory });
        else setEnv("VERYFRONT_SERVICE_LAYER", "local");
        await withMockFetch(
          (() =>
            Promise.resolve(Response.json({ id: "cloud-new" }, { status: 201 }))) as typeof fetch,
          async () => {
            const answers: Record<string, string> = {
              "How should your agent get a model?": "cloud",
              "Choose a cloud project:": "new",
            };
            const choice = await chooseCloudProject(
              directory,
              (question) => Promise.resolve(answers[question] ?? null),
              { quiet: true },
            );
            assertEquals(choice, "linked");
          },
        );
        assertEquals(await Deno.readTextFile(`${directory}/.env`), "APP_NAME=demo\n");
        // The file's value is undone now; a value the shell exported stays.
        assertEquals(
          getEnv("VERYFRONT_SERVICE_LAYER"),
          origin === "shell" ? "local" : undefined,
        );
      });
    } finally {
      if (previous === undefined) deleteEnv("VERYFRONT_SERVICE_LAYER");
      else setEnv("VERYFRONT_SERVICE_LAYER", previous);
      deleteEnv("APP_NAME");
      __resetEnvLoaderForTests();
    }
  });
}

for (const kind of ["multiline value", "env.local override"]) {
  it(`choosing Cloud keeps the service layer for a ${kind}`, async () => {
    const previous = getEnv("VERYFRONT_SERVICE_LAYER");
    try {
      await withCloudSetup(async (directory) => {
        const content = kind === "multiline value"
          ? 'VERYFRONT_SERVICE_LAYER=local\nEXAMPLE="first\nVERYFRONT_SERVICE_LAYER=local\n"\n'
          : "VERYFRONT_SERVICE_LAYER=local\n";
        await Deno.writeTextFile(`${directory}/.env`, content);
        if (kind === "env.local override") {
          await Deno.writeTextFile(`${directory}/.env.local`, "VERYFRONT_SERVICE_LAYER=local\n");
        }
        deleteEnv("VERYFRONT_SERVICE_LAYER");
        await loadAdditionalEnv({ cwd: directory });
        await withMockFetch(
          (() =>
            Promise.resolve(Response.json({ id: "cloud-new" }, { status: 201 }))) as typeof fetch,
          async () => {
            const answers: Record<string, string> = {
              "How should your agent get a model?": "cloud",
              "Choose a cloud project:": "new",
            };
            await chooseCloudProject(
              directory,
              (question) => Promise.resolve(answers[question] ?? null),
              { quiet: true },
            );
          },
        );
        if (kind === "multiline value") {
          // Only the top-level setting goes; the quoted example stays intact.
          assertEquals(
            await Deno.readTextFile(`${directory}/.env`),
            'EXAMPLE="first\nVERYFRONT_SERVICE_LAYER=local\n"\n',
          );
        } else {
          assertEquals(await Deno.readTextFile(`${directory}/.env`), "");
          assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), "local");
        }
      });
    } finally {
      if (previous === undefined) deleteEnv("VERYFRONT_SERVICE_LAYER");
      else setEnv("VERYFRONT_SERVICE_LAYER", previous);
      deleteEnv("EXAMPLE");
      __resetEnvLoaderForTests();
    }
  });
}

it("choosing Cloud after own key over a blank service layer turns Cloud back on", async () => {
  const saved = ["OPENAI_API_KEY", "VERYFRONT_SERVICE_LAYER"].map((name) =>
    [name, getEnv(name)] as const
  );
  try {
    await withCloudSetup(async (directory) => {
      deleteEnv("VERYFRONT_SERVICE_LAYER");
      await Deno.writeTextFile(`${directory}/.env`, "VERYFRONT_SERVICE_LAYER=\n");
      await chooseCloudProject(
        directory,
        (question) =>
          Promise.resolve(
            question === "How should your agent get a model?" ? "key" : "OPENAI_API_KEY",
          ),
        {
          promptForEnvVars: () =>
            Promise.resolve({
              envContent: "",
              envExampleContent: "",
              values: { OPENAI_API_KEY: "<API_KEY>" },
            }),
        },
      );
      await withMockFetch(
        (() =>
          Promise.resolve(Response.json({ id: "cloud-new" }, { status: 201 }))) as typeof fetch,
        async () => {
          const answers: Record<string, string> = {
            "How should your agent get a model?": "cloud",
            "Choose a cloud project:": "new",
          };
          await chooseCloudProject(
            directory,
            (question) => Promise.resolve(answers[question] ?? null),
            { quiet: true },
          );
        },
      );
      assertEquals(
        parse(await Deno.readTextFile(`${directory}/.env`)).VERYFRONT_SERVICE_LAYER,
        "",
      );
    });
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    _resetEnvironmentConfig();
  }
});

it("clears saved local mode with runtime dotenv comments", async () => {
  const printed: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => void printed.push(args.map(String).join(" "));
  try {
    await withCloudSetup(async (directory) => {
      const content = "// a comment the runtime loader accepts\nVERYFRONT_SERVICE_LAYER=local\n";
      await Deno.writeTextFile(`${directory}/.env`, content);
      await withMockFetch(
        (() =>
          Promise.resolve(Response.json({ id: "cloud-new" }, { status: 201 }))) as typeof fetch,
        async () => {
          const answers: Record<string, string> = {
            "How should your agent get a model?": "cloud",
            "Choose a cloud project:": "new",
          };
          const choice = await chooseCloudProject(
            directory,
            (question) => Promise.resolve(answers[question] ?? null),
            { quiet: true },
          );
          assertEquals(choice, "linked");
        },
      );
      assertEquals(
        await Deno.readTextFile(`${directory}/.env`),
        "// a comment the runtime loader accepts\n",
      );
      assertEquals((await readProjectLink(directory))?.projectId, "cloud-new");
      assertEquals(printed.length, 0);
    });
  } finally {
    console.log = originalLog;
  }
});

it("uses an existing key directly before applying a stored Cloud login", async () => {
  const names = ["OPENAI_API_KEY", "VERYFRONT_SERVICE_LAYER", "VERYFRONT_API_TOKEN"];
  const saved = names.map((name) => [name, getEnv(name)] as const);
  try {
    setEnv("OPENAI_API_KEY", "<API_KEY>");
    deleteEnv("VERYFRONT_SERVICE_LAYER");
    deleteEnv("VERYFRONT_API_TOKEN");
    assertEquals(useExistingProviderKey(), true);
    const context = await applyRuntimeAuthContext({
      apiToken: "stored-login",
      apiTokenSource: "token-store",
    });
    assertEquals(context.serviceLayer, "local");
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    deleteHostSecret("VERYFRONT_API_TOKEN");
    _resetEnvironmentConfig();
  }
});

it("accepts runtime dotenv comments when saving an own key", async () => {
  const directory = await makeTempDirWithOptions();
  const saved = ["OPENAI_API_KEY", "VERYFRONT_SERVICE_LAYER"].map((name) =>
    [name, getEnv(name)] as const
  );
  try {
    deleteEnv("VERYFRONT_SERVICE_LAYER");
    const original = "// runtime comment\nAPP_NAME=demo\n";
    await Deno.writeTextFile(`${directory}/.env`, original);
    assertEquals(
      await chooseCloudProject(directory, (question) =>
        Promise.resolve(
          question === "How should your agent get a model?" ? "key" : "OPENAI_API_KEY",
        ), {
        promptForEnvVars: () =>
          Promise.resolve({
            envContent: "",
            envExampleContent: "",
            values: { OPENAI_API_KEY: "<API_KEY>" },
          }),
      }),
      "key",
    );
    assertEquals((await Deno.readTextFile(`${directory}/.env`)).startsWith(original), true);
    assertEquals(getEnv("OPENAI_API_KEY"), "<API_KEY>");
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    _resetEnvironmentConfig();
    await Deno.remove(directory, { recursive: true });
  }
});

it("preserves explicit routing and leaves a keyless environment unchanged", () => {
  const names = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "MISTRAL_API_KEY",
    "VERYFRONT_SERVICE_LAYER",
  ];
  const saved = names.map((name) => [name, getEnv(name)] as const);
  try {
    for (const name of names) deleteEnv(name);
    assertEquals(useExistingProviderKey(), false);
    assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), undefined);
    setEnv("GOOGLE_GENERATIVE_AI_API_KEY", "<API_KEY>");
    assertEquals(useExistingProviderKey(), true);
    assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), "local");
    setEnv("VERYFRONT_SERVICE_LAYER", "cloud");
    assertEquals(useExistingProviderKey(), true);
    assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), "cloud");
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    _resetEnvironmentConfig();
  }
});
